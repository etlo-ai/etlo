import { readStored, writeStored } from '~/lib/storage'
import { createStore } from '~/lib/store'

export type SourceCardDialog = 'none' | 'deleting' | 'editing' | 'resyncing'

export interface SourceCardState {
  open: boolean
  dialog: SourceCardDialog
}

export interface SourceOpenStorage {
  read: () => string | null
  write: (value: string | null) => void
}

function sourceOpenKey(sourceId: string): string {
  return `etlo:data-source-open:${sourceId}`
}

export function browserSourceOpenStorage(sourceId: string): SourceOpenStorage {
  const key = sourceOpenKey(sourceId)
  return {
    read: () => readStored(key),
    write: (value) => writeStored(key, value),
  }
}

function readSourceOpen(storage: SourceOpenStorage, fallback: boolean): boolean {
  const saved = storage.read()
  return saved === null ? fallback : saved === 'true'
}

export function createSourceCardStore(defaultOpen: boolean, storage: SourceOpenStorage) {
  return createStore<
    SourceCardState,
    {
      setOpen: (open: boolean) => void
      clearStoredOpen: () => void
      setDialog: (dialog: Exclude<SourceCardDialog, 'none'>, open: boolean) => void
    }
  >({ open: readSourceOpen(storage, defaultOpen), dialog: 'none' }, (read, publish) => ({
    setOpen: (open) => {
      const current = read()
      if (current.open !== open) publish({ ...current, open })
      storage.write(String(open))
    },
    clearStoredOpen: () => {
      storage.write(null)
    },
    setDialog: (target, open) => {
      const current = read()
      let dialog = current.dialog
      if (open) dialog = target
      else if (current.dialog === target) dialog = 'none'
      if (dialog !== current.dialog) publish({ ...current, dialog })
    },
  }))
}
