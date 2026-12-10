import { createStore } from '~/lib/store'

interface TableColumnsState {
  open: string | null
  dragged: string[] | null
}

const INITIAL: TableColumnsState = { open: null, dragged: null }

export function createTableColumnsStore() {
  return createStore(INITIAL, (read, publish) => ({
    setOpen: (name: string, open: boolean) => {
      const current = read()
      let next = current.open
      if (open) next = name
      else if (current.open === name) next = null
      if (current.open !== next) publish({ ...current, open: next })
    },
    startDrag: (order: string[]) => publish({ ...read(), dragged: order }),
    reorderDrag: (reorder: (current: string[]) => string[]) => {
      const current = read()
      if (!current.dragged) return
      const next = reorder(current.dragged)
      if (next !== current.dragged) publish({ ...current, dragged: next })
    },
    endDrag: (canceled: boolean): string[] | null => {
      const current = read()
      const dropped = current.dragged
      if (dropped !== null) publish({ ...current, dragged: null })
      return canceled ? null : dropped
    },
  }))
}
