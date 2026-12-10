import { createStore } from '~/lib/store'

export function createSqlDialogStore() {
  return createStore(false, (_read, publish) => ({
    open: () => publish(true),
    setOpen: (next: boolean) => publish(next),
  }))
}

export interface WidgetMenuViewSnapshot {
  viewAsTable: boolean
  canSearchRows: boolean
  hasCopyImage: boolean
}

export function createWidgetMenuFreezeStore() {
  return createStore<
    WidgetMenuViewSnapshot | undefined,
    {
      freeze: (snapshot: WidgetMenuViewSnapshot) => void
      release: () => void
    }
  >(undefined, (read, publish) => ({
    freeze: (snapshot) => {
      if (read() !== undefined) return
      publish(snapshot)
    },
    release: () => {
      if (read() === undefined) return
      publish(undefined)
    },
  }))
}
