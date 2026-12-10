import type { QueryClient, QueryKey } from '@tanstack/react-query'
import { toast } from '~/components/ui/toast'
import { client, EngineError, type DashboardData } from '~/lib/engine'
import { copySnapshotMetadata } from '~/features/dashboard/dashboard-stream'
import { reportError } from '~/lib/errors'
import { queryKeys } from '~/lib/query-keys'

type SaveResult = Pick<Awaited<ReturnType<typeof client.editTextBlock>>, 'dashboard' | 'commit' | 'head'>

function isView(data: unknown): data is DashboardData {
  if (typeof data !== 'object' || data === null) return false
  if (!('head' in data) || !('widgets' in data)) return false
  if ('draft' in data && data.draft === true) return false
  return Array.isArray(data.widgets)
}

const editBases = new Map<string, string | undefined>()

function viewHead(queryClient: QueryClient, id: string) {
  let shown: DashboardData | undefined
  let shownAt = -1
  for (const query of queryClient.getQueryCache().findAll({ queryKey: queryKeys.dashboard.one(id) })) {
    const view = query.state.data
    if (!isView(view)) continue
    if (query.isActive()) return view.head ?? undefined
    if (query.state.dataUpdatedAt <= shownAt) continue
    shown = view
    shownAt = query.state.dataUpdatedAt
  }
  return shown?.head ?? undefined
}

export function beginEdit(queryClient: QueryClient, id: string) {
  editBases.set(id, viewHead(queryClient, id))
}

export function editBase(queryClient: QueryClient, id: string) {
  if (editBases.has(id)) return editBases.get(id)
  return viewHead(queryClient, id)
}

export function applySavedDashboard(queryClient: QueryClient, id: string, result: SaveResult) {
  editBases.set(id, result.head ?? undefined)
  queryClient.setQueriesData({ queryKey: queryKeys.dashboard.one(id) }, (old: unknown) => {
    if (!isView(old)) return old
    const next = { ...old, dashboard: result.dashboard, head: result.head }
    copySnapshotMetadata(old, next)
    return next
  })
}

export const staleSave = (error: Error) => error instanceof EngineError && error.status === 409

type SaveErrorMove =
  | { kind: 'reload'; refetch: readonly QueryKey[]; message: string }
  | { kind: 'report'; error: Error; what: string }

export function saveErrorMove(error: Error, saving: string): SaveErrorMove {
  if (!staleSave(error)) return { kind: 'report', error, what: `save the ${saving}` }
  return {
    kind: 'reload',
    refetch: [queryKeys.dashboard.all, queryKeys.history.all],
    message: 'Someone else changed this dashboard; it has been reloaded',
  }
}

export function carryOutSaveErrorMove(queryClient: QueryClient, move: SaveErrorMove, onReload?: () => void) {
  if (move.kind === 'report') return reportError(move.error, move.what)
  onReload?.()
  for (const queryKey of move.refetch) void queryClient.invalidateQueries({ queryKey })
  toast({ title: move.message, type: 'error' })
}

export function undoToast(message: string, commit: SaveResult['commit'], undone: string, warning?: string) {
  const toastId = toast({
    title: message,
    description: warning,
    type: warning === undefined ? 'success' : 'warning',
    action: commit
      ? {
          label: 'Undo',
          onAction: () => {
            toast.dismiss(toastId)
            void client.undo({ id: commit }).then(
              () => toast({ title: undone, type: 'success' }),
              (e: Error) => toast({ title: e.message, type: 'error' }),
            )
          },
        }
      : undefined,
  })
}
