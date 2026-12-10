import { createStore } from '~/lib/store'
import type { RenameEnd } from '~/features/shell/dashboard-menu-item-store'

type FolderItemState = { kind: 'idle' } | { kind: 'renaming'; draft: string } | { kind: 'coloring' }

const IDLE: FolderItemState = { kind: 'idle' }
const COLORING: FolderItemState = { kind: 'coloring' }

function sameState(before: FolderItemState, after: FolderItemState): boolean {
  if (before.kind !== after.kind) return false
  return before.kind !== 'renaming' || after.kind !== 'renaming' || before.draft === after.draft
}

export function createDashboardFolderItemStore() {
  let shouldRefocus = false

  return createStore(
    IDLE,
    (read, publish) => ({
      startRename: (name: string) => {
        shouldRefocus = false
        publish({ kind: 'renaming', draft: name })
      },
      editDraft: (draft: string) => {
        if (read().kind !== 'renaming') return
        publish({ kind: 'renaming', draft })
      },
      finishRename: (
        save: boolean,
        end: RenameEnd,
        currentName: string,
        onRename: (name: string) => void,
      ) => {
        const current = read()
        if (current.kind !== 'renaming') return
        shouldRefocus = end === 'key'
        publish(IDLE)
        if (!save) return
        const trimmed = current.draft.trim()
        if (!trimmed || trimmed === currentName) return
        onRename(trimmed)
      },
      setColoring: (open: boolean) => {
        if (open) publish(COLORING)
        else if (read().kind === 'coloring') publish(IDLE)
      },
      takeRefocus: () => {
        if (!shouldRefocus) return false
        shouldRefocus = false
        return true
      },
    }),
    sameState,
  )
}
