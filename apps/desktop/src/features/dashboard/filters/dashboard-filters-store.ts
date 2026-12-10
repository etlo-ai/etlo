import type { SelectFilterMode } from '~/features/dashboard/filters/filter-reading'
import type { SelectItemValue } from '~/lib/engine'
import { createStore } from '~/lib/store'

export function createFilterPopoverStore() {
  return createStore(false, (_read, publish) => ({
    setOpen: (open: boolean) => publish(open),
    close: () => publish(false),
  }))
}

interface SelectFilterState {
  open: boolean
  search: string
  pinned: readonly SelectItemValue[]
  pendingMode: SelectFilterMode | null
}

const CLOSED_SELECT: SelectFilterState = { open: false, search: '', pinned: [], pendingMode: null }

export function createFilterBarResetStore() {
  return createStore(0, (read, publish) => ({
    bump: () => publish(read() + 1),
  }))
}

export function createSelectFilterStore() {
  return createStore(CLOSED_SELECT, (read, publish) => {
    const close = () => {
      const current = read()
      if (!current.open) return
      publish({ ...current, open: false })
    }
    return {
      setOpen: (open: boolean, selected: readonly SelectItemValue[] = []) => {
        if (!open) {
          close()
          return
        }
        if (read().open) return
        publish({ open: true, search: '', pinned: [...selected], pendingMode: null })
      },
      close,
      resetClosed: () => {
        if (read().open) return
        publish(CLOSED_SELECT)
      },
      setSearch: (search: string) => {
        const current = read()
        if (current.search === search) return
        publish({ ...current, search })
      },
      setMode: (pendingMode: SelectFilterMode | null) => {
        const current = read()
        if (current.pendingMode === pendingMode) return
        publish({ ...current, pendingMode })
      },
    }
  })
}
