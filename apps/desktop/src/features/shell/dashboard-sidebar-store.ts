import type { QueryClient } from '@tanstack/react-query'
import { useSelector } from '~/lib/effect-store'
import { workspacePrefix, type DashboardFolder, type Overview } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'
import { readStored, writeStored } from '~/lib/storage'
import { createStore } from '~/lib/store'

export type DashboardSummary = Overview['dashboards'][number]

interface CreatingFolderState {
  draft: string
  dashboardId: string | null
}

interface OptimisticFoldersState {
  seq: number
  base: readonly DashboardFolder[] | undefined
  folders: DashboardFolder[]
}

export interface DashboardSidebarState {
  pinnedIds: readonly string[]
  collapsedFolderIds: readonly string[]
  pinnedCollapsed: boolean
  sectionOpen: boolean
  creatingFolder: CreatingFolderState | null
  optimisticFolders: OptimisticFoldersState | null
  draggingDashboardId: string | null
}

interface PersistedSidebarPrefs {
  pinnedIds: string[]
  collapsedFolderIds: string[]
  pinnedCollapsed: boolean
}

const STORAGE_KEY_BASE = 'etlo:dashboard-sidebar'

function storageKey(): string {
  const prefix = typeof location === 'undefined' ? '' : workspacePrefix()
  return prefix ? `${STORAGE_KEY_BASE}:${prefix}` : STORAGE_KEY_BASE
}

interface StorageDeps {
  read: (key: string) => string | null
  write: (key: string, value: string | null) => void
}

const browserStorage: StorageDeps = { read: readStored, write: writeStored }

function uniqueStrings(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of value) {
    if (typeof item === 'string' && item.length > 0 && !seen.has(item)) {
      seen.add(item)
      result.push(item)
    }
  }
  return result
}

function readPrefs(storage: StorageDeps, key: string): PersistedSidebarPrefs {
  const raw = storage.read(key)
  if (!raw) return { pinnedIds: [], collapsedFolderIds: [], pinnedCollapsed: false }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { pinnedIds: [], collapsedFolderIds: [], pinnedCollapsed: false }
    }
    const record = parsed as Record<string, unknown>
    return {
      pinnedIds: uniqueStrings(record.pinnedIds),
      collapsedFolderIds: uniqueStrings(record.collapsedFolderIds),
      pinnedCollapsed: record.pinnedCollapsed === true,
    }
  } catch {
    return { pinnedIds: [], collapsedFolderIds: [], pinnedCollapsed: false }
  }
}

function writePrefs(storage: StorageDeps, key: string, state: DashboardSidebarState) {
  const payload: PersistedSidebarPrefs = {
    pinnedIds: [...state.pinnedIds],
    collapsedFolderIds: [...state.collapsedFolderIds],
    pinnedCollapsed: state.pinnedCollapsed,
  }
  storage.write(key, JSON.stringify(payload))
}

export function createDashboardSidebarStore(
  storage: StorageDeps = browserStorage,
  key: string = storageKey(),
) {
  const prefs = readPrefs(storage, key)
  const initial: DashboardSidebarState = {
    ...prefs,
    sectionOpen: true,
    creatingFolder: null,
    optimisticFolders: null,
    draggingDashboardId: null,
  }

  return createStore(initial, (read, publish) => {
    const updatePrefs = (updater: (current: DashboardSidebarState) => DashboardSidebarState) => {
      const next = updater(read())
      writePrefs(storage, key, next)
      publish(next)
    }

    return {
      togglePin: (dashboardId: string) => {
        updatePrefs((current) => {
          const pinned = current.pinnedIds.includes(dashboardId)
          const pinnedIds = pinned
            ? current.pinnedIds.filter((id) => id !== dashboardId)
            : [...current.pinnedIds, dashboardId]
          return { ...current, pinnedIds }
        })
      },
      setPinned: (dashboardId: string, pinned: boolean) => {
        const current = read()
        const has = current.pinnedIds.includes(dashboardId)
        if (has === pinned) return
        updatePrefs((state) => ({
          ...state,
          pinnedIds: pinned
            ? [...state.pinnedIds, dashboardId]
            : state.pinnedIds.filter((id) => id !== dashboardId),
        }))
      },
      toggleFolderCollapsed: (folderId: string) => {
        updatePrefs((current) => {
          const collapsed = current.collapsedFolderIds.includes(folderId)
          const collapsedFolderIds = collapsed
            ? current.collapsedFolderIds.filter((id) => id !== folderId)
            : [...current.collapsedFolderIds, folderId]
          return { ...current, collapsedFolderIds }
        })
      },
      expandFolder: (folderId: string) => {
        if (!read().collapsedFolderIds.includes(folderId)) return
        updatePrefs((current) => ({
          ...current,
          collapsedFolderIds: current.collapsedFolderIds.filter((id) => id !== folderId),
        }))
      },
      togglePinnedCollapsed: () => {
        updatePrefs((current) => ({ ...current, pinnedCollapsed: !current.pinnedCollapsed }))
      },
      setSectionOpen: (sectionOpen: boolean) => {
        const current = read()
        if (current.sectionOpen === sectionOpen) return
        publish({ ...current, sectionOpen })
      },
      startCreateFolder: (dashboardId: string | null = null) => {
        publish({ ...read(), sectionOpen: true, creatingFolder: { draft: '', dashboardId } })
      },
      editCreateFolderDraft: (draft: string) => {
        const current = read()
        if (!current.creatingFolder) return
        publish({ ...current, creatingFolder: { ...current.creatingFolder, draft } })
      },
      finishCreateFolder: (
        save: boolean,
        onCreate: (input: { name: string; dashboardId?: string }) => OptimisticFoldersState | void,
      ) => {
        const current = read()
        const creating = current.creatingFolder
        if (!creating) return
        if (!save) {
          publish({ ...current, creatingFolder: null })
          return
        }
        const name = creating.draft.trim()
        if (!name) {
          publish({ ...current, creatingFolder: null })
          return
        }
        const input = creating.dashboardId ? { name, dashboardId: creating.dashboardId } : { name }
        const optimistic = onCreate(input) ?? null
        publish({
          ...read(),
          creatingFolder: null,
          ...(optimistic ? { optimisticFolders: optimistic } : {}),
        })
      },
      setOptimisticFolders: (optimisticFolders: OptimisticFoldersState | null) => {
        publish({ ...read(), optimisticFolders })
      },
      clearOptimisticFolders: (seq: number) => {
        const current = read()
        if (current.optimisticFolders?.seq !== seq) return
        publish({ ...current, optimisticFolders: null })
      },
      startDrag: (dashboardId: string) => {
        publish({ ...read(), draggingDashboardId: dashboardId })
      },
      endDrag: () => {
        const current = read()
        if (current.draggingDashboardId === null) return
        publish({ ...current, draggingDashboardId: null })
      },
    }
  })
}

const dashboardSidebarStore = createDashboardSidebarStore()

export const useDashboardPinnedIds = () => useSelector(dashboardSidebarStore, (state) => state.pinnedIds)
export const useDashboardCollapsedFolderIds = () =>
  useSelector(dashboardSidebarStore, (state) => state.collapsedFolderIds)
export const useDashboardPinnedCollapsed = () =>
  useSelector(dashboardSidebarStore, (state) => state.pinnedCollapsed)
export const useDashboardSectionOpen = () => useSelector(dashboardSidebarStore, (state) => state.sectionOpen)
export const useDashboardCreatingFolder = () =>
  useSelector(dashboardSidebarStore, (state) => state.creatingFolder)
export const useDashboardOptimisticFolders = () =>
  useSelector(dashboardSidebarStore, (state) => state.optimisticFolders)
export const useDashboardDraggingId = () =>
  useSelector(dashboardSidebarStore, (state) => state.draggingDashboardId)
export const useIsDashboardPinned = (dashboardId: string) =>
  useSelector(dashboardSidebarStore, (state) => state.pinnedIds.includes(dashboardId))

export const toggleDashboardPin = (dashboardId: string) => dashboardSidebarStore.togglePin(dashboardId)
export const setDashboardPinned = (dashboardId: string, pinned: boolean) =>
  dashboardSidebarStore.setPinned(dashboardId, pinned)
export const toggleFolderCollapsed = (folderId: string) =>
  dashboardSidebarStore.toggleFolderCollapsed(folderId)
export const expandFolder = (folderId: string) => dashboardSidebarStore.expandFolder(folderId)
export const togglePinnedCollapsed = () => dashboardSidebarStore.togglePinnedCollapsed()
export const setDashboardsSectionOpen = (open: boolean) => dashboardSidebarStore.setSectionOpen(open)
export const startCreateFolder = (dashboardId: string | null = null) =>
  dashboardSidebarStore.startCreateFolder(dashboardId)
export const editCreateFolderDraft = (draft: string) => dashboardSidebarStore.editCreateFolderDraft(draft)
export const finishCreateFolder = (
  save: boolean,
  onCreate: (input: { name: string; dashboardId?: string }) => OptimisticFoldersState | void,
) => dashboardSidebarStore.finishCreateFolder(save, onCreate)
export const setOptimisticFolders = (optimistic: OptimisticFoldersState | null) =>
  dashboardSidebarStore.setOptimisticFolders(optimistic)
export const clearOptimisticFolders = (seq: number) => dashboardSidebarStore.clearOptimisticFolders(seq)
export const startDashboardDrag = (dashboardId: string) => dashboardSidebarStore.startDrag(dashboardId)
export const endDashboardDrag = () => dashboardSidebarStore.endDrag()

let folderMutationSeq = 0

export function nextFolderMutationSeq(): number {
  folderMutationSeq += 1
  return folderMutationSeq
}

export function applyFoldersToOverview(
  queryClient: QueryClient,
  seq: number,
  folders: DashboardFolder[],
): void {
  if (seq !== folderMutationSeq) return
  queryClient.setQueryData<Overview>(queryKeys.overview, (prev) =>
    prev ? { ...prev, dashboardFolders: folders } : prev,
  )
}

export function buildOptimisticFolders(
  queryClient: QueryClient,
  seq: number,
  transform: (folders: readonly DashboardFolder[]) => DashboardFolder[],
): OptimisticFoldersState | undefined {
  const base = queryClient.getQueryData<Overview>(queryKeys.overview)?.dashboardFolders
  if (!base) return undefined
  const current = dashboardSidebarStore.getSnapshot().optimisticFolders
  const source = current && current.base === base ? current.folders : base
  return { seq, base, folders: transform(source) }
}

export function optimisticCreateFolders(
  folders: readonly DashboardFolder[],
  input: { name: string; dashboardId?: string },
  tempId: string,
): DashboardFolder[] {
  const { dashboardId } = input
  const base = dashboardId
    ? folders.map((folder) =>
        folder.dashboards.includes(dashboardId)
          ? { ...folder, dashboards: folder.dashboards.filter((id) => id !== dashboardId) }
          : folder,
      )
    : [...folders]
  return [...base, { id: tempId, name: input.name, dashboards: dashboardId ? [dashboardId] : [] }]
}

export function optimisticMoveFolders(
  folders: readonly DashboardFolder[],
  dashboardId: string,
  folderId: string | null,
): DashboardFolder[] {
  const stripped = folders.map((folder) =>
    folder.dashboards.includes(dashboardId)
      ? { ...folder, dashboards: folder.dashboards.filter((id) => id !== dashboardId) }
      : folder,
  )
  if (folderId === null) return stripped
  return stripped.map((folder) =>
    folder.id === folderId ? { ...folder, dashboards: [...folder.dashboards, dashboardId] } : folder,
  )
}

export function optimisticUpdateFolder(
  folders: readonly DashboardFolder[],
  id: string,
  patch: { name?: string; color?: string | null },
): DashboardFolder[] {
  return folders.map((folder) => {
    if (folder.id !== id) return folder
    const name = patch.name ?? folder.name
    const color = patch.color === null ? undefined : (patch.color ?? folder.color)
    return color !== undefined
      ? { id: folder.id, name, color, dashboards: folder.dashboards }
      : { id: folder.id, name, dashboards: folder.dashboards }
  })
}

export function optimisticDeleteFolder(folders: readonly DashboardFolder[], id: string): DashboardFolder[] {
  return folders.filter((folder) => folder.id !== id)
}

export interface OrganizedDashboards {
  pinned: DashboardSummary[]
  folders: { folder: DashboardFolder; dashboards: DashboardSummary[] }[]
  ungrouped: DashboardSummary[]
  folderByDashboardId: Map<string, DashboardFolder>
}

export function organizeDashboards(
  dashboards: readonly DashboardSummary[],
  folders: readonly DashboardFolder[],
  pinnedIds: readonly string[],
): OrganizedDashboards {
  const byId = new Map(dashboards.map((dashboard) => [dashboard.id, dashboard]))
  const folderByDashboardId = new Map<string, DashboardFolder>()
  const groupedIds = new Set<string>()

  const organizedFolders = folders.map((folder) => {
    const members: DashboardSummary[] = []
    for (const id of folder.dashboards) {
      const dashboard = byId.get(id)
      if (!dashboard || groupedIds.has(id)) continue
      groupedIds.add(id)
      folderByDashboardId.set(id, folder)
      members.push(dashboard)
    }
    return { folder, dashboards: members }
  })

  const ungrouped = dashboards.filter((dashboard) => !groupedIds.has(dashboard.id))
  const pinned: DashboardSummary[] = []
  for (const id of pinnedIds) {
    const dashboard = byId.get(id)
    if (dashboard) pinned.push(dashboard)
  }

  return { pinned, folders: organizedFolders, ungrouped, folderByDashboardId }
}
