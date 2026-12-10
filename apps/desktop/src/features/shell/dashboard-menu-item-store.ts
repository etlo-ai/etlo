import { scheduleTimeout } from '~/lib/browser'
import { createStore } from '~/lib/store'

export const HOVER_PREFETCH_DELAY_MS = 150

export type RenameEnd = 'key' | 'blur'

export type DashboardMenuItemState =
  | { kind: 'idle' }
  | { kind: 'renaming'; draft: string }
  | { kind: 'deleting' }

export interface DashboardMenuItemDependencies {
  scheduleTimeout: (callback: () => void, ms: number) => () => void
}

const IDLE: DashboardMenuItemState = { kind: 'idle' }
const DELETING: DashboardMenuItemState = { kind: 'deleting' }

function browserDashboardMenuItemDependencies(): DashboardMenuItemDependencies {
  return { scheduleTimeout }
}

function sameState(before: DashboardMenuItemState, after: DashboardMenuItemState): boolean {
  if (before.kind !== after.kind) return false
  return before.kind !== 'renaming' || after.kind !== 'renaming' || before.draft === after.draft
}

export function createDashboardMenuItemStore(
  dependencies: DashboardMenuItemDependencies = browserDashboardMenuItemDependencies(),
) {
  let shouldRefocus = false
  let cancelPrefetch: (() => void) | undefined

  function cancelHoverPrefetch() {
    cancelPrefetch?.()
    cancelPrefetch = undefined
  }

  return createStore<
    DashboardMenuItemState,
    {
      startRename: (title: string) => void
      editDraft: (draft: string) => void
      finishRename: (
        save: boolean,
        end: RenameEnd,
        currentTitle: string,
        onRename: (title: string) => void,
      ) => void
      setDeleting: (open: boolean) => void
      takeRefocus: () => boolean
      scheduleHoverPrefetch: (prefetch: () => void) => void
      cancelHoverPrefetch: () => void
    }
  >(
    IDLE,
    (read, publish) => ({
      startRename: (title) => {
        cancelHoverPrefetch()
        shouldRefocus = false
        publish({ kind: 'renaming', draft: title })
      },
      editDraft: (draft) => {
        const current = read()
        if (current.kind !== 'renaming') return
        publish({ kind: 'renaming', draft })
      },
      finishRename: (save, end, currentTitle, onRename) => {
        const current = read()
        if (current.kind !== 'renaming') return
        shouldRefocus = end === 'key'
        publish(IDLE)
        if (!save) return
        const trimmed = current.draft.trim()
        if (!trimmed || trimmed === currentTitle) return
        onRename(trimmed)
      },
      setDeleting: (open) => {
        if (open) publish(DELETING)
        else if (read().kind === 'deleting') publish(IDLE)
      },
      takeRefocus: () => {
        if (!shouldRefocus) return false
        shouldRefocus = false
        return true
      },
      scheduleHoverPrefetch: (prefetch) => {
        cancelHoverPrefetch()
        cancelPrefetch = dependencies.scheduleTimeout(() => {
          cancelPrefetch = undefined
          prefetch()
        }, HOVER_PREFETCH_DELAY_MS)
      },
      cancelHoverPrefetch,
    }),
    sameState,
  )
}
